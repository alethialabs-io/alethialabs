// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// TEMPORARY (#9475): attributes the chunks a route adds over a parent route to their SOURCE files,
// through the build's source maps (productionBrowserSourceMaps, also temporary). Removed before merge.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DEC = new Map([...B64].map((c, i) => [c, i]));

/** Decode one VLQ segment into numbers. */
function vlq(seg) {
	const out = [];
	let v = 0;
	let shift = 0;
	for (const ch of seg) {
		const d = DEC.get(ch);
		v += (d & 31) << shift;
		if (d & 32) shift += 5;
		else {
			out.push(v & 1 ? -(v >>> 1) : v >>> 1);
			v = 0;
			shift = 0;
		}
	}
	return out;
}

/** Bytes of generated code per source file, for one chunk and its map (sections merged in order). */
function attribute(code, map) {
	const sections = map.sections ? map.sections.map((s) => ({ off: s.offset, map: s.map })) : [{ off: { line: 0, column: 0 }, map }];
	const lines = code.split("\n");
	/** every mapping point, in generated order: [line, col, source name or null] */
	const points = [];
	for (const { off, map: m } of sections) {
		// A section start is a boundary: whatever came before it ends here.
		points.push([off.line, off.column, null]);
		const sources = m.sources ?? [];
		let src = 0;
		const mlines = (m.mappings ?? "").split(";");
		for (let li = 0; li < mlines.length; li++) {
			let col = 0;
			for (const seg of mlines[li].split(",")) {
				if (!seg) continue;
				const f = vlq(seg);
				col += f[0];
				if (f.length >= 4) src += f[1];
				const line = off.line + li;
				const c = li === 0 ? off.column + col : col;
				points.push([line, c, f.length >= 4 ? sources[src] ?? "?" : null]);
			}
		}
	}
	points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const bytes = new Map();
	for (let i = 0; i < points.length; i++) {
		const [line, col, name] = points[i];
		const next = points[i + 1];
		const end = next && next[0] === line ? next[1] : (lines[line] ?? "").length;
		const key = name ?? "(unmapped)";
		bytes.set(key, (bytes.get(key) ?? 0) + Math.max(0, end - col));
	}
	return bytes;
}

/** A source path folded to a package or an app directory. */
function bucket(src) {
	const s = src.replace(/^.*?\[project\]\//, "").replace(/^turbopack:\/\/\/?/, "");
	const nm = s.lastIndexOf("node_modules/");
	if (nm !== -1) {
		const rest = s.slice(nm + 13).split("/");
		return `npm:${rest[0].startsWith("@") ? `${rest[0]}/${rest[1]}` : rest[0]}`;
	}
	return s.replace(/\s.*$/, "");
}

/** Print the chunks each route adds over a parent route, attributed to sources. */
export function explain(rows, consoleDir) {
	const chunkDir = path.join(consoleDir, ".next", "static", "chunks");
	const listing = existsSync(chunkDir) ? readdirSync(chunkDir) : [];
	console.log(`EXPLAIN maps on disk: ${listing.filter((n) => n.endsWith(".map")).length} of ${listing.length} files in .next/static/chunks; e.g. ${listing.filter((n) => n.endsWith(".map")).slice(0, 3).join(" ")}`);
	const first = rows.find((r) => r.route === "/_not-found")?.firstLoadChunkPaths?.[0];
	if (first && existsSync(path.join(consoleDir, first))) console.log(`EXPLAIN tail of ${first}: ${readFileSync(path.join(consoleDir, first), "utf8").slice(-200).replace(/\s+/g, " ")}`);
	const by = new Map(rows.map((r) => [r.route, new Set((r.firstLoadChunkPaths ?? []).filter((c) => c.endsWith(".js")))]));
	const pairs = [
		["/_not-found", null],
		["/[org]/~/support", "/_not-found"],
		["/[org]/~/support/ask", "/[org]/~/support"],
		["/[org]/~/support/cases/[id]", "/[org]/~/support"],
		["/[org]/[project]/architecture", "/[org]/~/support"],
		["/[org]/~/settings/sso", "/[org]/~/support"],
	];
	for (const [route, parent] of pairs) {
		const mine = by.get(route);
		if (!mine) continue;
		const base = parent ? by.get(parent) ?? new Set() : new Set();
		const files = new Map();
		const pkgs = new Map();
		let total = 0;
		let unmapped = 0;
		for (const c of [...mine].filter((x) => !base.has(x))) {
			const f = path.join(consoleDir, c);
			if (!existsSync(f)) continue;
			const code = readFileSync(f, "utf8");
			const gz = gzipSync(code).length;
			total += gz;
			const url = /\/\/# sourceMappingURL=(\S+)\s*$/.exec(code.slice(-500))?.[1];
			const mapFile = url && !url.startsWith("data:") ? path.resolve(path.dirname(f), decodeURIComponent(url)) : `${f}.map`;
			if (!existsSync(mapFile)) {
				unmapped += gz;
				continue;
			}
			const attr = attribute(code, JSON.parse(readFileSync(mapFile, "utf8")));
			const raw = [...attr.values()].reduce((a, b) => a + b, 0) || 1;
			for (const [src, b] of attr) {
				const est = (b / raw) * gz;
				const s = src.replace(/^.*?\[project\]\//, "");
				files.set(s, (files.get(s) ?? 0) + est);
				const k = bucket(src);
				pkgs.set(k, (pkgs.get(k) ?? 0) + est);
			}
		}
		console.log(`\n#### EXPLAIN ${route} over ${parent ?? "(nothing)"}: +${(total / 1000).toFixed(1)} kB gzip (${(unmapped / 1000).toFixed(1)} kB without a map)`);
		const npm = [...pkgs].filter(([k]) => k.startsWith("npm:")).sort((a, b) => b[1] - a[1]).slice(0, 30);
		console.log(`EXPLAIN packages: ${npm.map(([k, v]) => `${k.slice(4)} ${(v / 1000).toFixed(1)}`).join(" · ")}`);
		const own = [...files].filter(([k]) => !k.includes("node_modules/")).sort((a, b) => b[1] - a[1]).slice(0, 40);
		console.log(`EXPLAIN own files: ${own.map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}`).join(" · ")}`);
		const dirs = new Map();
		for (const [k, v] of files) {
			if (k.includes("node_modules/")) continue;
			const d = k.split("/").slice(0, 3).join("/");
			dirs.set(d, (dirs.get(d) ?? 0) + v);
		}
		console.log(`EXPLAIN own dirs: ${[...dirs].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}`).join(" · ")}`);
	}
}
