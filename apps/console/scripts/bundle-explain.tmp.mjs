// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
//
// TEMPORARY (#9475): prints which chunks each heavy route adds over its parent and which known
// libraries each chunk carries (by strings that survive minification). Removed before merge.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const SIGS = {
	mermaid: /mermaid/i,
	katex: /katex/,
	shiki: /shiki|tm-grammar|textmate/i,
	streamdown: /streamdown/,
	xyflow: /react-flow__|xyflow/,
	elkjs: /org\.eclipse\.elk|elkjs/,
	lexical: /lexical/i,
	posthog: /posthog/i,
	zod: /ZodError|\$ZodType/,
	"drizzle": /drizzle|pgEnum|PgColumn/,
	"better-auth": /better-auth/,
	stripe: /js\.stripe\.com|stripe/i,
	"phone-flags": /react-phone-number-input|flag-icons|purecatamphetamine/,
	"ai-sdk": /@ai-sdk|ai-sdk|AI_APICallError|UIMessageStream/,
	"orpc": /orpc/i,
	"react-query": /tanstack|QueryClient/,
	"react-hook-form": /react-hook-form|useFormContext/,
	"base-ui": /base-ui|data-base-ui/i,
	"date-fns": /date-fns|formatDistance/,
	"next-intl": /next-intl|IntlError/,
	"lucide": /lucide/,
	"dnd-kit": /dnd-kit|DndContext/i,
	"tanstack-table": /getCoreRowModel|getSortedRowModel/,
	"uqr": /uqr|QrCode/i,
	"sonner": /sonner/,
	"cmdk": /cmdk/,
	"day-picker": /rdp-|react-day-picker/,
	"input-otp": /input-otp/,
	"remark/rehype/micromark": /micromark|remark|rehype|mdast|hast/,
	"d3": /d3-|d3\./,
	"cytoscape": /cytoscape/,
	"dagre": /dagre/,
	"next-runtime": /__NEXT_|next-router|turbopack/i,
	"react-dom": /react-dom|__REACT_DEVTOOLS/,
	"zustand": /zustand/,
	"messages/i18n": /"[a-z]+\.[a-zA-Z]+\.[a-zA-Z]+":/,
};

/** Print the chunks each route adds over a parent route, with library signatures. */
export function explain(rows, consoleDir) {
	const by = new Map(rows.map((r) => [r.route, new Set((r.firstLoadChunkPaths ?? []).filter((c) => c.endsWith(".js")))]));
	const size = (c) => {
		const f = path.join(consoleDir, c);
		return existsSync(f) ? gzipSync(readFileSync(f)).length : 0;
	};
	const pairs = [
		["/_not-found", null],
		["/login", "/_not-found"],
		["/[org]/~/support", "/_not-found"],
		["/[org]/~/support/ask", "/[org]/~/support"],
		["/[org]/~/support/cases/[id]", "/[org]/~/support"],
		["/[org]/[project]/architecture", "/[org]/~/support"],
		["/[org]/~/settings/sso", "/[org]/~/support"],
		["/[org]/~/new", "/[org]/~/support"],
		["/onboarding", "/_not-found"],
		["/gift/[code]", "/_not-found"],
	];
	for (const [route, parent] of pairs) {
		const mine = by.get(route);
		if (!mine) continue;
		const base = parent ? by.get(parent) ?? new Set() : new Set();
		const extra = [...mine].filter((c) => !base.has(c)).map((c) => ({ c, kB: size(c) / 1000 })).sort((a, b) => b.kB - a.kB);
		const total = extra.reduce((s, x) => s + x.kB, 0);
		console.log(`\n#### EXPLAIN ${route} over ${parent ?? "(nothing)"}: +${total.toFixed(1)} kB in ${extra.length} chunks`);
		for (const { c, kB } of extra.slice(0, 25)) {
			if (kB < 3) continue;
			const src = readFileSync(path.join(consoleDir, c), "utf8");
			const hits = Object.entries(SIGS).filter(([, re]) => re.test(src)).map(([k]) => k);
			const sample = (src.match(/"(?:use client|[@a-z][\w./-]{6,60})"/g) ?? []).slice(0, 0);
			console.log(`EXPLAIN ${kB.toFixed(1).padStart(7)} kB ${path.basename(c)}  [${hits.join(", ")}] ${sample.join(" ")}`);
			const paths = [...new Set(src.match(/\[project\][^"'\s]{0,120}|node_modules\/[^"'\s]{0,80}/g) ?? [])].slice(0, 12);
			if (paths.length) console.log(`EXPLAIN     paths: ${paths.join(" | ")}`);
			if (route === "/_not-found" && kB > 20) console.log(`EXPLAIN     head: ${src.slice(0, 300).replace(/\s+/g, " ")}`);
		}
	}
}
