// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// The product-exercise inventory reads the repository through this one object, rooted wherever
// the caller says, so the self-test can point the whole generator at a fixture tree written to a
// temporary directory and the real run at the checkout. Every path in and out is repo-relative
// with forward slashes, which is also what the committed inventory records.

import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/** Directories no section ever means to read. Dependency caches and build output only. */
const SKIP_DIRS = new Set(["node_modules", ".next", ".turbo", "dist", ".git", "coverage"]);

/**
 * @typedef {object} Tree
 * @property {string} root                                absolute repository root
 * @property {(rel: string) => string} read               repo-relative read; throws when absent
 * @property {(rel: string) => boolean} exists            file or directory exists
 * @property {(rel: string) => boolean} isDir             directory exists
 * @property {(rel: string, test?: (rel: string) => boolean) => string[]} list
 *           every FILE under `rel`, recursively, sorted; [] when `rel` is missing
 */

/**
 * A Tree over the directory `root`.
 * @param {string} root absolute path
 * @returns {Tree}
 */
export function makeTree(root) {
	const abs = (rel) => path.join(root, rel);
	/** @type {Map<string, string>} */
	const cache = new Map();
	return {
		root,
		read(rel) {
			const hit = cache.get(rel);
			if (hit !== undefined) return hit;
			const text = readFileSync(abs(rel), "utf8");
			cache.set(rel, text);
			return text;
		},
		exists(rel) {
			try {
				statSync(abs(rel));
				return true;
			} catch {
				return false;
			}
		},
		isDir(rel) {
			try {
				return statSync(abs(rel)).isDirectory();
			} catch {
				return false;
			}
		},
		list(rel, test) {
			/** @type {string[]} */
			const out = [];
			const walk = (dirRel) => {
				let entries;
				try {
					entries = readdirSync(abs(dirRel), { withFileTypes: true });
				} catch {
					return;
				}
				for (const e of entries) {
					const childRel = dirRel === "" ? e.name : `${dirRel}/${e.name}`;
					if (e.isDirectory()) {
						if (!SKIP_DIRS.has(e.name)) walk(childRel);
					} else if (e.isFile() && (test === undefined || test(childRel))) {
						out.push(childRel);
					}
				}
			};
			walk(rel);
			return out.sort();
		},
	};
}

/**
 * Byte-order comparison, so a sort means the same thing on every machine and locale.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function byCodeUnit(a, b) {
	return a < b ? -1 : a > b ? 1 : 0;
}
