// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Just enough TypeScript reading for the inventory: find an `export const X = …`, walk the TOP
// LEVEL of an object or array literal, and read a field's literal value. It skips comments,
// strings, template literals (with nested `${…}`) and regex literals, so a `}` inside any of them
// cannot close a literal early: a brace counter that does not know about them drops every entry
// after the first string that contains one, which reads as a smaller surface, not as an error.
//
// It is not a TypeScript parser and does not pretend to be. Every caller states the SHAPE it reads
// and refuses when the shape is not there, rather than returning less.

/** Characters after which a `/` starts a regex literal rather than a division. */
const REGEX_PRECEDERS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "\n"]);

/**
 * If a comment, string, template or regex literal STARTS at `i`, the index of its last character;
 * otherwise -1.
 * @param {string} src
 * @param {number} i
 * @returns {number}
 */
export function tsLiteralEnd(src, i) {
	const c = src[i];
	const n = src[i + 1];
	if (c === "/" && n === "/") {
		const nl = src.indexOf("\n", i);
		return nl === -1 ? src.length - 1 : nl - 1;
	}
	if (c === "/" && n === "*") {
		const end = src.indexOf("*/", i + 2);
		return end === -1 ? src.length - 1 : end + 1;
	}
	if (c === '"' || c === "'") {
		for (let j = i + 1; j < src.length; j++) {
			if (src[j] === "\\") {
				j++;
				continue;
			}
			if (src[j] === c || src[j] === "\n") return j;
		}
		return src.length - 1;
	}
	if (c === "`") {
		for (let j = i + 1; j < src.length; j++) {
			if (src[j] === "\\") {
				j++;
				continue;
			}
			if (src[j] === "`") return j;
			if (src[j] === "$" && src[j + 1] === "{") {
				const close = matchClose(src, j + 1);
				if (close === -1) return src.length - 1;
				j = close;
			}
		}
		return src.length - 1;
	}
	if (c === "/") {
		let k = i - 1;
		while (k >= 0 && (src[k] === " " || src[k] === "\t")) k--;
		const prev = k < 0 ? "\n" : src[k];
		const prevWord = /(?:return|typeof|case|in|of)$/.test(src.slice(Math.max(0, k - 6), k + 1));
		if (!REGEX_PRECEDERS.has(prev) && !prevWord) return -1;
		let inClass = false;
		for (let j = i + 1; j < src.length; j++) {
			const d = src[j];
			if (d === "\\") {
				j++;
				continue;
			}
			if (d === "\n") return -1;
			if (inClass) {
				if (d === "]") inClass = false;
			} else if (d === "[") inClass = true;
			else if (d === "/") {
				let e = j + 1;
				while (/[a-z]/.test(src[e] ?? "")) e++;
				return e - 1;
			}
		}
		return -1;
	}
	return -1;
}

/**
 * The index of the bracket closing the one at `open` (`{`, `[` or `(`), or -1.
 * @param {string} src
 * @param {number} open
 * @returns {number}
 */
export function matchClose(src, open) {
	const pairs = { "{": "}", "[": "]", "(": ")" };
	/** @type {string[]} */
	const stack = [];
	for (let i = open; i < src.length; i++) {
		const skip = tsLiteralEnd(src, i);
		if (skip !== -1) {
			i = skip;
			continue;
		}
		const c = src[i];
		if (c in pairs) stack.push(pairs[/** @type {"{"|"["|"("} */ (c)]);
		else if (c === "}" || c === "]" || c === ")") {
			if (stack.pop() !== c) return -1;
			if (stack.length === 0) return i;
		}
	}
	return -1;
}

/**
 * Where the value of `export const NAME` (with or without a type annotation) starts, or -1.
 * @param {string} src
 * @param {string} name
 * @returns {number} index of the first character of the initialiser
 */
export function exportConstValue(src, name) {
	const re = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${name}\\b[^=\\n]*=\\s*`, "g");
	const m = re.exec(src);
	return m === null ? -1 : m.index + m[0].length;
}

/**
 * @typedef {object} Entry
 * @property {string|null} key     the property name, or null for a spread
 * @property {string|null} spread  the spread identifier (`...NAME`), or null
 * @property {string} value        the value's source text, trimmed
 */

/**
 * The top-level entries of the object literal whose `{` is at `open`.
 * @param {string} src
 * @param {number} open
 * @returns {Entry[]}
 */
export function objectEntries(src, open) {
	const close = matchClose(src, open);
	if (src[open] !== "{" || close === -1) throw new Error(`no object literal at offset ${open}`);
	return splitTopLevel(src, open + 1, close).map((part) => {
		const spread = /^\.\.\.\s*([A-Za-z0-9_$]+)\s*$/.exec(part);
		if (spread) return { key: null, spread: spread[1], value: "" };
		const kv = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$]+))\s*:\s*([\s\S]*)$/.exec(part);
		if (kv) return { key: kv[1] ?? kv[2] ?? kv[3], spread: null, value: kv[4].trim() };
		const shorthand = /^([A-Za-z0-9_$]+)$/.exec(part);
		if (shorthand) return { key: shorthand[1], spread: null, value: shorthand[1] };
		return { key: null, spread: null, value: part };
	});
}

/**
 * The top-level elements of the array literal whose `[` is at `open`, as source text.
 * @param {string} src
 * @param {number} open
 * @returns {string[]}
 */
export function arrayElements(src, open) {
	const close = matchClose(src, open);
	if (src[open] !== "[" || close === -1) throw new Error(`no array literal at offset ${open}`);
	return splitTopLevel(src, open + 1, close);
}

/**
 * Split src[from, to) on top-level commas, dropping comments and empty parts.
 * @param {string} src
 * @param {number} from
 * @param {number} to
 * @returns {string[]}
 */
function splitTopLevel(src, from, to) {
	/** @type {string[]} */
	const parts = [];
	let buf = "";
	for (let i = from; i < to; i++) {
		const skip = tsLiteralEnd(src, i);
		if (skip !== -1) {
			const isComment = src[i] === "/" && (src[i + 1] === "/" || src[i + 1] === "*");
			if (!isComment) buf += src.slice(i, skip + 1);
			i = skip;
			continue;
		}
		const c = src[i];
		if (c === "{" || c === "[" || c === "(") {
			const close = matchClose(src, i);
			if (close === -1 || close > to) throw new Error(`unbalanced ${c} at offset ${i}`);
			buf += src.slice(i, close + 1);
			i = close;
			continue;
		}
		if (c === ",") {
			if (buf.trim() !== "") parts.push(buf.trim());
			buf = "";
			continue;
		}
		buf += c;
	}
	if (buf.trim() !== "") parts.push(buf.trim());
	return parts;
}

/**
 * The string value of a literal: `"x"`, `'x'` or a backtick string with no substitution. Null
 * for anything else (an identifier, an expression).
 * @param {string} text
 * @returns {string|null}
 */
export function stringLiteral(text) {
	const t = text.trim().replace(/\s+as\s+const$/, "");
	const m = /^"((?:[^"\\]|\\.)*)"$|^'((?:[^'\\]|\\.)*)'$|^`([^`$]*)`$/.exec(t);
	if (m === null) return null;
	return m[1] ?? m[2] ?? m[3] ?? null;
}

/**
 * The strings of an array literal of string literals (`["a", "b"] as const`); throws when any
 * element is not one, because a list read short is a smaller denominator nobody notices.
 * @param {string} src
 * @param {number} open index of the `[`
 * @returns {string[]}
 */
export function stringArray(src, open) {
	return arrayElements(src, open).map((el) => {
		const s = stringLiteral(el);
		if (s === null) throw new Error(`array element is not a string literal: ${el.slice(0, 60)}`);
		return s;
	});
}
