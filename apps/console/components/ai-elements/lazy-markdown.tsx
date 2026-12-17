// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
"use client";

import dynamic from "next/dynamic";
import { Skeleton } from "@repo/ui/skeleton";

// The chat's markdown renderer, split out of the first load (#9475).
//
// Streamdown and the parsers behind it were most of what the two chat pages shipped on top of the
// shell: `/[org]/~/support/ask` measured 1341 kB of first-load JS and `/[org]/~/support/cases/[id]`
// 1207 kB, against ~750 kB for a plain signed-in page. The ask page renders no message at first
// paint, so it does not need the renderer until an answer arrives; `preloadMarkdown()` starts the
// fetch when a conversation mounts, so it is normally in hand before the first token is.
//
// A thread that IS server-rendered (a case with replies) keeps its server HTML while the chunk loads:
// `next/dynamic` is `React.lazy` under a Suspense boundary, and a boundary being hydrated keeps the
// markup it was sent rather than showing the fallback. The fallback below is only seen by a message
// rendered on the client before the chunk has arrived: one skeleton line, the shared loading surface.

/** The renderer's chunk. Shared by the component below and `preloadMarkdown`. */
function load() {
	return import("./markdown-body");
}

/** Streamdown with the chat's plugins, fetched on first render. */
export const LazyMarkdown = dynamic(() => load().then((m) => m.MarkdownBody), {
	loading: () => <Skeleton className="h-4 w-2/3" />,
});

/** Starts fetching the renderer before the first message needs it. */
export function preloadMarkdown(): void {
	void load();
}
