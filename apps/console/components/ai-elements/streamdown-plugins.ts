// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { cjk } from "@streamdown/cjk";
import { math } from "@streamdown/math";
import type { DiagramPlugin, MermaidConfig } from "@streamdown/mermaid";
import type { PluginConfig } from "streamdown";

// The chat renderer's streamdown plugins, in one place for `MessageResponse` and `Reasoning`.
//
// MERMAID IS LOADED WHEN A DIAGRAM RENDERS, not with the page. `@streamdown/mermaid` imports
// `mermaid` statically, and mermaid (d3, dagre, its parsers) rode in every chat page's markdown
// renderer for a fenced block almost no message contains: deferring it (with shiki, in
// ./code-block.tsx) took `/[org]/~/support/ask` from 1341 to 1099 kB of gzip first-load JS (#9475). Streamdown only ever calls
// `getMermaid(config).render(id, source)`, and `render` is already asynchronous (the block shows
// its loading state until it resolves), so deferring the import behind it changes when the bytes
// arrive and nothing about what renders. `initialize` is kept for the interface and applies on the
// next render, exactly as the real plugin's `getMermaid(config)` re-initializes before rendering.

let realMermaid: Promise<DiagramPlugin> | null = null;

/** The real mermaid plugin, imported on first use and shared after. */
function loadMermaid(): Promise<DiagramPlugin> {
	realMermaid ??= import("@streamdown/mermaid").then((m) => m.mermaid);
	return realMermaid;
}

/** A `DiagramPlugin` with the real plugin's shape that imports mermaid only when it renders. */
export const lazyMermaid: DiagramPlugin = {
	name: "mermaid",
	type: "diagram",
	language: "mermaid",
	getMermaid(config?: MermaidConfig) {
		let current = config;
		return {
			initialize(next: MermaidConfig) {
				current = next;
			},
			async render(id: string, source: string) {
				const plugin = await loadMermaid();
				return plugin.getMermaid(current).render(id, source);
			},
		};
	},
};

/** The plugins every chat surface renders markdown with. */
export const streamdownPlugins: PluginConfig = { cjk, math, mermaid: lazyMermaid };
